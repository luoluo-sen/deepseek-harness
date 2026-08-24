/**
 * Explicit environment layer for official AGY subprocess launches.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/process-environment
 */

import type { ResolvedProcessAuth } from './auth-policy.ts'

const PROXY_ENV_NAMES = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'])
const FORBIDDEN_ENV_NAMES = new Set(['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME'])

/**
 * Build only the explicit overrides merged after DSH subprocess scrubbing.
 * Ambient HOME/keyring access remains the official CLI's responsibility.
 * @param auth - Ephemeral auth resolved for this process launch.
 * @param proxyEnvironment - Optional standard proxy variables.
 * @returns immutable explicit environment overrides.
 */
export function buildAgyProcessEnvironment(
  auth: ResolvedProcessAuth,
  proxyEnvironment: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> {
  const env: Record<string, string> = {}
  for (const [rawName, value] of Object.entries(proxyEnvironment)) {
    const name = rawName.toUpperCase()
    if (FORBIDDEN_ENV_NAMES.has(name) || name.startsWith('DSH_')) {
      throw new Error(`AGY child environment must not override ${rawName}`)
    }
    if (!PROXY_ENV_NAMES.has(name)) {
      throw new Error(`unsupported AGY child environment variable ${rawName}`)
    }
    if (value.length > 0) env[name] = value
  }
  for (const [name, value] of Object.entries(auth.env)) {
    if (name !== 'GEMINI_API_KEY') throw new Error(`unsupported AGY authentication variable ${name}`)
    env[name] = value
  }
  return Object.freeze(env)
}
