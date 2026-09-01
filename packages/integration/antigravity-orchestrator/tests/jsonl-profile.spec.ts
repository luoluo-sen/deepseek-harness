import { existsSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import SessionStore, { type SessionEvent } from '@deepseek-ai/dsh-session'
import SessionPersistenceJsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { AntigravityDomainStore } from '../src/domain/store.ts'

const directories: string[] = []
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }) })

describe('real JSONL profile composition', () => {
  it('writes the AGY domain to a healthy database and sessions to the JSONL root', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agy-profile-'))
    directories.push(directory)
    const storagePath = join(directory, 'storage.sqlite3')
    const sessionsRoot = join(directory, 'sessions')
    const ctx = new Context()
    await ctx.plugin(Storage)
    await ctx.plugin(StorageSqlite, { path: storagePath, journalMode: 'wal' })
    await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: { antigravity_orchestrator: 'sqlite' } })
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionPersistenceJsonl, { root: sessionsRoot })
    const storeFiber = await ctx.plugin(AntigravityDomainStore)
    await ctx.antigravityStore.setSettings({
      ...ctx.antigravityStore.settings(),
      updatedAt: '2026-08-24T00:00:00.000Z',
    })
    // Persistence has no artifact for an empty session; a balanced completed
    // turn is the smallest log and materializes one JSONL file.
    const seed: SessionEvent[] = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const session = ctx.sessions.create(undefined, { seed })
    await ctx.sessions.flush(session)
    await storeFiber.dispose()
    await ctx.fiber.dispose()

    expect(storagePath).not.toBe(sessionsRoot)
    const storageDb = new DatabaseSync(storagePath)
    expect(storageDb.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    const units = storageDb.prepare('SELECT name, version FROM units WHERE name = ?').get('antigravity_orchestrator')
    expect(units).toEqual({ name: 'antigravity_orchestrator', version: 1 })
    storageDb.close()
    expect(existsSync(sessionsRoot)).toBe(true)
    const entries = readdirSync(join(sessionsRoot, '_no-cwd'))
    expect(entries.length).toBeGreaterThan(0)
    const files = entries.flatMap((name) => readdirSync(join(sessionsRoot, '_no-cwd', name)))
    expect(files.some((name) => /^session\.jsonl(\.zstd)?$/.test(name))).toBe(true)
  })
})
