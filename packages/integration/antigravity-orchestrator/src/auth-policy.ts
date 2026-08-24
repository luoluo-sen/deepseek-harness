/**
 * Official AGY authentication ownership policy.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/auth-policy
 */

import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { AccountRecord } from './domain/spec.ts'

/** Process-launch authentication facts; values live only for the invocation. */
export type ResolvedProcessAuth =
  | { readonly kind: 'keyring-single'; readonly env: Readonly<Record<string, never>> }
  | { readonly kind: 'gemini-api-key'; readonly env: Readonly<{ GEMINI_API_KEY: string }> }
  | { readonly kind: 'external-worker'; readonly env: Readonly<Record<string, never>>; readonly workerRef: string }

/** Public account authentication facts with no credential value or token path. */
export interface PublicAuthView {
  readonly mode: AccountRecord['authMode']
  readonly credentialConfigured: boolean
  readonly workerRef?: string
  readonly limitation: string
}

/**
 * Resolve authentication at process launch. Google OAuth remains implicit in
 * official AGY/OS keyring; only a Gemini reference reaches a child env.
 * @param account - Durable value-free account metadata.
 * @param credentials - DSH credential provider resolved for this operation.
 * @returns ephemeral launch facts.
 */
export async function resolveProcessAuth(
  account: AccountRecord,
  credentials: CredentialProvider,
): Promise<ResolvedProcessAuth> {
  switch (account.authMode) {
    case 'keyring-single':
      return { kind: 'keyring-single', env: {} }
    case 'gemini-api-key': {
      const reference = account.credentialRef
      if (reference === undefined) throw new Error(`account ${account.id} has no Gemini credential reference`)
      const resolved = await credentials.resolve(reference)
      if (resolved === undefined) throw new Error(`Gemini credential ${reference} is not configured`)
      if (resolved.value.trim().length === 0) throw new Error(`Gemini credential ${reference} resolved to an empty value`)
      return { kind: 'gemini-api-key', env: Object.freeze({ GEMINI_API_KEY: resolved.value }) }
    }
    case 'external-worker': {
      const workerRef = account.workerRef
      if (workerRef === undefined) throw new Error(`account ${account.id} has no external worker reference`)
      return { kind: 'external-worker', env: {}, workerRef }
    }
  }
}

/**
 * Build a value-free configuration view. Credential availability is resolved
 * through `describe`, never by reading the value.
 */
export async function publicAuthView(
  account: AccountRecord,
  credentials: CredentialProvider,
): Promise<PublicAuthView> {
  switch (account.authMode) {
    case 'keyring-single':
      return {
        mode: account.authMode,
        credentialConfigured: true,
        limitation: 'One current Google identity per operating-system user and keyring.',
      }
    case 'gemini-api-key': {
      const reference = account.credentialRef
      if (reference === undefined) throw new Error(`account ${account.id} has no Gemini credential reference`)
      const info = await credentials.describe(reference)
      return {
        mode: account.authMode,
        credentialConfigured: info.configured,
        limitation: 'The key is resolved per launch and is never returned by this view.',
      }
    }
    case 'external-worker': {
      const workerRef = account.workerRef
      if (workerRef === undefined) throw new Error('account ' + account.id + ' has no external worker reference')
      return {
        mode: account.authMode,
        credentialConfigured: true,
        workerRef,
        limitation: 'Authentication belongs to the trusted external worker.',
      }
    }
  }
}
