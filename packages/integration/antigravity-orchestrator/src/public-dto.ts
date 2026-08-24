/**
 * Value-free public projections for HTTP, UI, exports, and parent messages.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/public-dto
 */

import type { PublicAuthView } from './auth-policy.ts'
import type { AccountHealthRecord, AccountRecord } from './domain/spec.ts'
import type { AccountId } from './types.ts'

/** Public account view with no credential reference, proxy reference, or secret value. */
export interface PublicAccountDto {
  readonly id: AccountId
  readonly label: string
  readonly authMode: AccountRecord['authMode']
  readonly enabled: boolean
  readonly defaultModel?: string
  readonly defaultEffort?: AccountRecord['defaultEffort']
  readonly health: Readonly<AccountHealthRecord>
  readonly credentialConfigured: boolean
  readonly workerRef?: string
  readonly limitation: string
}

/** Project durable account metadata and a value-free credential description. */
export function publicAccountDto(account: AccountRecord, auth: PublicAuthView): PublicAccountDto {
  if (auth.mode !== account.authMode) throw new Error(`auth view mode ${auth.mode} does not match account mode ${account.authMode}`)
  return Object.freeze({
    id: account.id,
    label: account.label,
    authMode: account.authMode,
    enabled: account.enabled,
    ...(account.defaultModel === undefined ? {} : { defaultModel: account.defaultModel }),
    ...(account.defaultEffort === undefined ? {} : { defaultEffort: account.defaultEffort }),
    health: Object.freeze({ ...account.health }),
    credentialConfigured: auth.credentialConfigured,
    ...(auth.workerRef === undefined ? {} : { workerRef: auth.workerRef }),
    limitation: auth.limitation,
  })
}
