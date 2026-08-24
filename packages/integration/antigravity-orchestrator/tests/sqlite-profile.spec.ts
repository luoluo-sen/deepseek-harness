import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionPersistenceSqlite from '@deepseek-ai/dsh-session-persistence-sqlite'
import { AntigravityDomainStore } from '../src/domain/store.ts'

const directories: string[] = []
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }) })

describe('real SQLite profile composition', () => {
  it('writes AGY domain and SessionPersistence to distinct healthy databases', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agy-profile-'))
    directories.push(directory)
    const storagePath = join(directory, 'storage.sqlite3')
    const sessionsPath = join(directory, 'sessions.sqlite3')
    const ctx = new Context()
    await ctx.plugin(Storage)
    await ctx.plugin(StorageSqlite, { path: storagePath, journalMode: 'wal' })
    await ctx.plugin(StorageDomain, { backend: 'sqlite', routes: { antigravity_orchestrator: 'sqlite' } })
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionPersistenceSqlite, { path: sessionsPath, journalMode: 'wal' })
    const storeFiber = await ctx.plugin(AntigravityDomainStore)
    await ctx.antigravityStore.setSettings({
      ...ctx.antigravityStore.settings(),
      updatedAt: '2026-08-24T00:00:00.000Z',
    })
    await storeFiber.dispose()
    await ctx.fiber.dispose()

    expect(storagePath).not.toBe(sessionsPath)
    const storageDb = new DatabaseSync(storagePath)
    const sessionsDb = new DatabaseSync(sessionsPath)
    expect(storageDb.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    expect(sessionsDb.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    const units = storageDb.prepare('SELECT name, version FROM units WHERE name = ?').get('antigravity_orchestrator')
    expect(units).toEqual({ name: 'antigravity_orchestrator', version: 1 })
    storageDb.close()
    sessionsDb.close()
  })
})
