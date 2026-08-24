/**
 * Durable-secret exclusion checks for the Antigravity integration.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/security
 */

const SECRET_FIELDS = new Set([
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'oauth',
  'oauthtoken',
  'oauthcredential',
  'oauthsecret',
  'apikey',
  'password',
  'passwd',
  'cookie',
  'authorization',
  'credentialvalue',
  'credentialsecret',
  'proxypassword',
  'tokenfile',
  'secretkey',
  'privatekey',
  'bearertoken',
  'home',
  'home' + 'dir',
  'home' + 'drive',
  'home' + 'path',
  'user' + 'profile',
  'xdg' + 'config' + 'home',
  'xdg' + 'data' + 'home',
  'xdg' + 'runtime',
])

const SECRET_SUFFIXES = ['apikey', 'token', 'secret', 'password', 'passwd', 'cookie', 'authorization', 'credential', 'privatekey']

/**
 * Reject a value containing a credential-shaped object key before it reaches
 * Storage Domain, logs, exports, UI DTOs, or parent messages.
 * @param value - External or derived value proposed for durable storage.
 * @param root - Human-readable origin used in the failure.
 */
export function assertNoPersistedSecrets(value: unknown, root: string): void {
  visit(value, root, new Set<object>())
}

/** Bound and redact credential-shaped literals before an explicit prompt opt-in persists them. */
export function sanitizePrompt(prompt: string, maxChars = 4_000): string {
  const bounded = prompt.length <= maxChars ? prompt : prompt.slice(0, maxChars)
  return bounded
    .replace(/\b(?:AIza|ya29\.|1\/\/)\S{12,}\b/gi, '[redacted]')
    .replace(/\b(api[_-]?key|token|secret|password|passwd|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
}

function visit(value: unknown, path: string, seen: Set<object>): void {
  if (value === null || typeof value !== 'object') return
  if (seen.has(value)) throw new Error(`cyclic value cannot be persisted at ${path}`)
  seen.add(value)
  if (Array.isArray(value)) {
    value.forEach((item, index) => { visit(item, `${path}[${index}]`, seen) })
  } else {
    for (const [key, item] of Object.entries(value)) {
      const normalizedKey = normalizeKey(key)
      if (isSecretField(normalizedKey)) {
        throw new Error(`secret field ${path}.${key} must never enter Antigravity durable state`)
      }
      visit(item, `${path}.${key}`, seen)
    }
  }
  seen.delete(value)
}

function normalizeKey(key: string): string {
  return key.replaceAll('_', '').replaceAll('-', '').toLowerCase()
}

function isSecretField(normalizedKey: string): boolean {
  return SECRET_FIELDS.has(normalizedKey)
    || normalizedKey.startsWith('dsh')
    || normalizedKey.startsWith('xdg')
    || SECRET_SUFFIXES.some(suffix => normalizedKey.endsWith(suffix))
}
