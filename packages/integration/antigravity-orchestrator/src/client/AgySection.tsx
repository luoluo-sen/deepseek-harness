/** Settings-section redirect surface for the Antigravity dashboard. */

import { useEffect, useRef } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { navigateToAgy, resolveAgyUrl } from './url.ts'
import css from './AgySection.module.css'

/** Props supplied by the Settings slot, with navigation overrides for isolated tests. */
export interface AgySectionProps extends PropsRuntime<'settings.section'>, PropsLocale<'settings.agy'> {
  /** Replace browser navigation in an isolated render. */
  navigate?: (url: string) => void
  /** Replace the Host-projected dashboard URL in an isolated render. */
  targetUrl?: string
}

/**
 * Redirect to the dashboard when the Settings shell activates the AGY section.
 * @param props - Settings owner props, localized copy, and optional test overrides.
 * @returns A short redirect status with a native-link fallback.
 */
export function AgySection({ close, t, navigate, targetUrl }: AgySectionProps) {
  const destination = targetUrl ?? resolveAgyUrl()
  const navigated = useRef(false)

  useEffect(() => {
    if (navigated.current) return
    navigated.current = true
    if (navigate !== undefined) {
      close()
      navigate(destination)
      return
    }
    navigateToAgy(destination)
    const closeFallback = setTimeout(close, 1000)
    return () => { clearTimeout(closeFallback) }
  }, [close, destination, navigate])

  return (
    <div className={css.section} role="status" aria-live="polite">
      <h2 className={css.heading}>{t('title')}</h2>
      <p className={css.description}>{t('description')}</p>
      <a href={destination} className={css.link}>{t('openDirectly')}</a>
    </div>
  )
}
