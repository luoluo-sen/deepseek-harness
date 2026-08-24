import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { AgySessionBroker } from '../src/agy-session.ts'

class FakeProcess implements SubprocessHandle {
  readonly pid = 42
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly collected = {}
  readonly done: Promise<SubprocessOutcome>
  private resolveDone!: (outcome: SubprocessOutcome) => void
  terminated = false

  constructor() {
    this.stdin.resume()
    this.done = new Promise((resolve) => { this.resolveDone = resolve })
  }

  terminate(): void {
    if (this.terminated) return
    this.terminated = true
    this.finish({ exitCode: null, signal: 'SIGTERM' })
  }

  async waitForExit(): Promise<boolean> { await this.done; return true }

  finish(outcome: SubprocessOutcome = { exitCode: 0, signal: null }): void {
    this.stdin.end()
    this.stdout.end()
    this.stderr.end()
    this.resolveDone(outcome)
  }

  line(event: unknown): void { this.stdout.write(`${JSON.stringify(event)}\n`) }
  raw(line: string): void { this.stdout.write(`${line}\n`) }
}

function setup(conversationId?: string) {
  const child = new FakeProcess()
  const spawns: SubprocessSpawnSpec[] = []
  const writes: string[] = []
  child.stdin.on('data', (chunk) => { writes.push(String(chunk)) })
  const broker = new AgySessionBroker((spec) => { spawns.push(spec); return child }, {
    sessionId: 'session-1',
    argv: ['agy'],
    cwd: 'C:/workspace',
    graceMs: 1_000,
    ...(conversationId === undefined ? {} : { conversationId }),
  })
  return { broker, child, spawns, writes }
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve))

describe('AgySessionBroker', () => {
  it('keeps one process and serializes exact one-result turns', async () => {
    const h = setup()
    const first = h.broker.ask('first prompt')
    await expect(h.broker.ask('overlap')).rejects.toThrow(/unfinished turn/)
    await tick()
    h.child.line({ event: 'init', conversation_id: 'conv-1' })
    h.child.line({ event: 'result', result: { conversation_id: 'conv-1', response: 'one' } })
    await expect(first).resolves.toMatchObject({ turnId: 'session-1-turn-1', conversationId: 'conv-1' })
    const second = h.broker.ask('second prompt')
    await tick()
    h.child.line({ event: 'result', result: { conversation_id: 'conv-1', response: 'two' } })
    await expect(second).resolves.toMatchObject({ turnId: 'session-1-turn-2' })
    expect(h.spawns).toHaveLength(1)
    expect(h.writes).toHaveLength(2)
    h.child.finish()
    await h.broker.close()
    expect(h.broker.snapshot().state).toBe('closed')
    expect(h.broker.resourceCounts()).toEqual({ reader: 0, idleTimer: 0, activeTurn: 0, process: 0 })
  })

  it('rejects slash commands before process start or stdin write', async () => {
    const h = setup()
    await expect(h.broker.ask('/usage')).rejects.toThrow(/standalone/)
    expect(h.spawns).toEqual([])
    expect(h.writes).toEqual([])
  })

  it('destroys the process on malformed JSON and rejects the active turn', async () => {
    const h = setup()
    const turn = h.broker.ask('prompt')
    await tick()
    h.child.raw('{not-json')
    await expect(turn).rejects.toThrow(/invalid AGY stream-json/)
    await h.broker.whenClosed()
    expect(h.child.terminated).toBe(true)
    expect(h.broker.snapshot().state).toBe('closed')
    await expect(h.broker.ask('reuse')).rejects.toThrow(/unfinished turn|state closed/)
  })

  it('destroys the process when a second result has no active turn', async () => {
    const h = setup()
    const protocolErrors: Error[] = []
    const broker = new AgySessionBroker((spec) => { h.spawns.push(spec); return h.child }, {
      sessionId: 'session-1',
      argv: ['agy'],
      cwd: 'C:/workspace',
      graceMs: 1_000,
      onProtocolError: (error) => { protocolErrors.push(error) },
    })
    const turn = broker.ask('prompt')
    await tick()
    h.child.line({ event: 'result', result: { response: 'one' } })
    await turn
    h.child.line({ event: 'result', result: { response: 'duplicate' } })
    await broker.whenClosed()
    expect(protocolErrors[0]?.message).toMatch(/more than one result|without an active turn/)
    expect(h.child.terminated).toBe(true)
  })

  it('passes conversation id only through the cold-resume process argv', async () => {
    const h = setup('conv-cold')
    const turn = h.broker.ask('continue')
    await tick()
    expect(h.spawns[0]?.argv).toEqual([
      'agy', '--input-format', 'stream-json', '--output-format', 'stream-json', '--conversation', 'conv-cold',
    ])
    h.child.line({ event: 'result', result: { conversation_id: 'conv-cold', response: 'resumed' } })
    await turn
    h.child.finish()
    await h.broker.close()
  })

  it('aborting a turn terminates and awaits the process tree', async () => {
    const h = setup()
    const controller = new AbortController()
    const turn = h.broker.ask('cancel', { signal: controller.signal })
    controller.abort(new Error('stop'))
    await expect(turn).rejects.toThrow('stop')
    await h.broker.whenClosed()
    expect(h.child.terminated).toBe(true)
    expect(h.broker.resourceCounts()).toEqual({ reader: 0, idleTimer: 0, activeTurn: 0, process: 0 })
  })
})
