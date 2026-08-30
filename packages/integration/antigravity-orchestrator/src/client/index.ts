/**
 * Antigravity Orchestrator browser client plugin.
 *
 * Registers the 'AGY' section in Settings. When clicked, the section dismisses
 * the Settings modal and navigates to the same-origin Antigravity dashboard `/agy/`.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// Type-only: pulls the SlotRegistry service merge (ctx.slots).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { AgySection } from './AgySection.tsx'
import { en, NS, zh, type AgySettingsKey } from './locales.ts'

export type { AgySectionProps } from './AgySection.tsx'
export type { AgySettingsKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Antigravity settings entry copy. */
    'settings.agy': AgySettingsKey
  }
}

/** Required services (cordis fiber inject). */
export const inject = ['slots', 'locale']

/**
 * Register the Antigravity settings dictionary and mount the section into `settings.section`.
 * @param ctx - Browser plugin context carrying slots and locale services.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'antigravity-orchestrator: client dictionaries')

  const t = ctx.locale.bind(NS)

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'agy',
    order: 30,
    label: () => t('nav'),
    locale: NS,
  }, AgySection))
}
