/** Shared dashboard route projection used by the Host and browser client. */

/** Global injected into the Web document with the configured AGY dashboard path. */
export const AGY_DASHBOARD_ROUTE_GLOBAL = '__DSH_ANTIGRAVITY_ROUTE__'

/**
 * Normalize the configured dashboard prefix to one absolute pathname without a trailing slash.
 * @param value - Configured route prefix.
 * @returns Normalized dashboard pathname.
 */
export function normalizeAgyRoutePrefix(value: string | undefined): string {
  const segment = String(value || '/agy').trim().replace(/^\/+|\/+$/g, '')
  return segment === '' ? '/agy' : `/${segment}`
}

/**
 * Overwrite the Host-projected dashboard route global (tests and exotic hosts).
 * @param value - Normalized route prefix; undefined restores the default `/agy` (readers treat non-strings as unset).
 */
export function setAgyRouteGlobal(value: string | undefined): void {
  const globals = globalThis as unknown as Record<string, unknown>
  globals[AGY_DASHBOARD_ROUTE_GLOBAL] = value
}
