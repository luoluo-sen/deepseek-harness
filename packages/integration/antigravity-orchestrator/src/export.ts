/**
 * On-demand Store-backed export with temporary-file cleanup.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/export
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { AntigravityDomainStore } from './domain/store.ts'
import type { RunManager } from './run-manager.ts'
import type { RunId } from './types.ts'

/** Optional parent-session event source, kept abstract for SQLite/JSONL hosts. */
export interface ParentLogReader {
  read(sessionId: SessionId, limit: number): Promise<readonly unknown[]>
}

/** A temporary export that owns cleanup until delivery completes. */
export interface TemporaryExport {
  readonly path: string
  readonly filename: string
  readonly warning: string
  complete(): Promise<void>
  fail(): Promise<void>
}

/**
 * Build an export from Store records and parent-session summaries. The ZIP is
 * created under OS temp and is never recorded in Run state.
 */
export async function createTemporaryExport(options: {
  readonly store: AntigravityDomainStore
  readonly manager: RunManager
  readonly runId: RunId
  readonly ownerSessionId: SessionId
  readonly parentLogs?: ParentLogReader
  readonly maxEvents?: number
  readonly timeoutMs?: number
}): Promise<TemporaryExport> {
  const timeoutMs = options.timeoutMs ?? 30_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new TypeError('export timeoutMs must be positive')
  const run = options.store.getRunForOwner(options.runId, options.ownerSessionId)
  if (run === undefined) throw new Error(`unknown Antigravity run ${options.runId}`)
  const events = options.store.listEventsForOwner(options.runId, options.ownerSessionId)
    .slice(-(options.maxEvents ?? 2_000))
  const parent = options.parentLogs === undefined
    ? []
    : await withTimeout(options.parentLogs.read(options.ownerSessionId, 500), timeoutMs, 'parent session log read')
  const payload = {
    run,
    events,
    parentSessionEvents: parent,
    exportedAt: new Date().toISOString(),
  }
  const directory = await mkdtemp(join(tmpdir(), 'dsh-agy-export-'))
  const path = join(directory, `antigravity-run-${options.runId}.zip`)
  try {
    const archive = zipSync({
      'run.json': strToU8(JSON.stringify(run, null, 2) + '\n'),
      'events.json': strToU8(JSON.stringify(events, null, 2) + '\n'),
      'parent-session-events.json': strToU8(JSON.stringify(parent, null, 2) + '\n'),
      'manifest.json': strToU8(JSON.stringify({
        exportedAt: payload.exportedAt,
        runId: options.runId,
        includesRawToolPayloads: false,
        warning: 'Review code, commands, paths, and partial output before sharing.',
      }, null, 2) + '\n'),
    })
    await writeFile(path, archive, { mode: 0o600 })
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }

  let cleaned = false
  const cleanup = async (): Promise<void> => {
    if (cleaned) return
    cleaned = true
    await rm(directory, { recursive: true, force: true })
  }
  return {
    path,
    filename: `antigravity-run-${options.runId}.zip`,
    warning: 'Review code, commands, paths, partial output, and artifact references before sharing.',
    complete: cleanup,
    fail: cleanup,
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => { reject(new Error(`${label} exceeded ${timeoutMs}ms`)) }, timeoutMs)
        timer.unref()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
