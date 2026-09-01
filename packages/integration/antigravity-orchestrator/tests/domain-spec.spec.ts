import { describe, expect, it } from 'vitest'
import {
  ANTIGRAVITY_SETTINGS_ID,
  accountRecord,
  agySessionRecord,
  antigravityDomainSpec,
  artifactRecord,
  runEventRecord,
  runRecord,
  settingsRecord,
} from '../src/domain/spec.ts'

const now = '2026-08-24T00:00:00.000Z'

describe('antigravity DomainSpec v1', () => {
  it('declares the exact six durable tables', () => {
    expect(antigravityDomainSpec.name).toBe('antigravity_orchestrator')
    expect(antigravityDomainSpec.version).toBe(1)
    expect(Object.keys(antigravityDomainSpec.tables)).toEqual([
      'accounts',
      'settings',
      'runs',
      'run_events',
      'agy_sessions',
      'artifacts',
    ])
    expect('global' in antigravityDomainSpec).toBe(false)
  })

  it('parses each durable record and applies settings defaults', () => {
    expect(accountRecord.parse({
      id: 'account-1',
      label: 'Primary',
      authMode: 'keyring-single',
      enabled: true,
      createdAt: now,
      updatedAt: now,
    }).health.auth).toBe('unknown')

    expect(settingsRecord.parse({
      id: ANTIGRAVITY_SETTINGS_ID,
      schemaVersion: 1,
      createdAt: now,
      updatedAt: now,
    })).toMatchObject({ quotaMode: 'disabled', retentionDays: 30, maxEventsPerRun: 2_000 })

    expect(runRecord.parse({
      id: 'run-1',
      ownerSessionId: 'owner-1',
      accountId: 'account-1',
      taskLabel: 'test',
      taskHash: 'a'.repeat(64),
      cwd: 'C:/workspace',
      status: 'starting',
      outcomeClass: 'pending',
      eventSeq: 0,
      toolStepCount: 0,
      subagentCount: 0,
      partialOutputAvailable: false,
      artifactIds: [],
      terminalObservedByParent: false,
      startedAt: now,
      updatedAt: now,
    }).status).toBe('starting')

    expect(runEventRecord.parse({
      id: 'run-1:000000000001',
      runId: 'run-1',
      seq: 1,
      time: now,
      kind: 'lifecycle',
      type: 'prepared',
      payload: {},
      stateDelta: {},
    }).seq).toBe(1)

    expect(agySessionRecord.parse({
      id: 'agy-session-1',
      ownerSessionId: 'owner-1',
      accountId: 'account-1',
      status: 'idle',
      createdAt: now,
      updatedAt: now,
    }).status).toBe('idle')

    expect(artifactRecord.parse({
      id: 'artifact-1',
      runId: 'run-1',
      path: 'C:/workspace/report.json',
      sha256: 'b'.repeat(64),
      size: 10,
      status: 'referenced',
      createdAt: now,
      updatedAt: now,
    }).size).toBe(10)
  })

  it('rejects cross-mode auth fields and invalid records at the durable boundary', () => {
    const baseAccount = {
      id: 'account-1',
      label: 'Primary',
      enabled: true,
      createdAt: now,
      updatedAt: now,
    }
    expect(() => accountRecord.parse({ ...baseAccount, authMode: 'gemini-api-key' })).toThrow(/credentialRef/)
    expect(() => accountRecord.parse({ ...baseAccount, authMode: 'keyring-single', workerRef: 'worker-1' })).toThrow(/workerRef/)
    expect(() => settingsRecord.parse({
      id: ANTIGRAVITY_SETTINGS_ID,
      schemaVersion: 1,
      retentionDays: 0,
      createdAt: now,
      updatedAt: now,
    })).toThrow()
    expect(() => runRecord.parse({ id: 'run-1' })).toThrow()
    expect(() => runEventRecord.parse({
      id: 'event-1',
      runId: 'run-1',
      seq: 0,
      time: now,
      kind: 'token-delta',
      type: 'delta',
      payload: {},
      stateDelta: {},
    })).toThrow()
    expect(() => agySessionRecord.parse({ id: 'agy-session-1' })).toThrow()
    expect(() => artifactRecord.parse({
      id: 'artifact-1',
      runId: 'run-1',
      path: 'report.json',
      sha256: 'not-a-hash',
      size: 1,
      status: 'referenced',
      createdAt: now,
      updatedAt: now,
    })).toThrow()
  })
})
