import { describe, expect, it } from 'vitest'
import { buildAgyProcessEnvironment } from '../src/process-environment.ts'

describe('AGY process environment', () => {
  it('does not override HOME or XDG paths for keyring authentication', () => {
    const env = buildAgyProcessEnvironment({ kind: 'keyring-single', env: {} }, {
      HTTPS_PROXY: 'http://proxy.example:8080',
      NO_PROXY: 'localhost,127.0.0.1',
    })
    expect(env).toEqual({
      HTTPS_PROXY: 'http://proxy.example:8080',
      NO_PROXY: 'localhost,127.0.0.1',
    })
    expect(env).not.toHaveProperty('HOME')
    expect(env).not.toHaveProperty('USERPROFILE')
    expect(env).not.toHaveProperty('XDG_CONFIG_HOME')
    expect(env).not.toHaveProperty('XDG_CACHE_HOME')
  })

  it('adds only the ephemeral Gemini key for gemini-api-key mode', () => {
    expect(buildAgyProcessEnvironment({
      kind: 'gemini-api-key',
      env: { GEMINI_API_KEY: 'secret' },
    })).toEqual({ GEMINI_API_KEY: 'secret' })
  })

  it.each(['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'DSH_HOME'])(
    'rejects explicit %s overrides',
    (name) => {
      expect(() => buildAgyProcessEnvironment(
        { kind: 'keyring-single', env: {} },
        { [name]: 'C:/isolated' },
      )).toThrow(/must not override|unsupported/)
    },
  )

  it('rejects arbitrary environment keys instead of persisting or forwarding them', () => {
    expect(() => buildAgyProcessEnvironment(
      { kind: 'external-worker', env: {}, workerRef: 'worker-1' },
      { CUSTOM_SECRET: 'value' },
    )).toThrow(/unsupported/)
  })
})
