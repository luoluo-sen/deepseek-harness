/** Same-origin URL resolution and navigation for the Antigravity dashboard. */

import { AGY_DASHBOARD_ROUTE_GLOBAL, normalizeAgyRoutePrefix } from '../dashboard-route.ts'

function injectedRoutePrefix(): string | undefined {
  const value = (globalThis as unknown as Record<string, unknown>)[AGY_DASHBOARD_ROUTE_GLOBAL]
  return typeof value === 'string' ? value : undefined
}

/**
 * Resolve the same-origin Antigravity dashboard URL.
 * @param baseLocation - Current browser location or another origin-bearing URL.
 * @param routePrefix - Explicit route override; otherwise uses the Host injection and then `/agy`.
 * @returns Absolute same-origin URL ending in a slash.
 */
export function resolveAgyUrl(
  baseLocation: Location | URL | string = typeof window !== 'undefined' ? window.location : 'http://localhost',
  routePrefix?: string,
): string {
  const pathname = `${normalizeAgyRoutePrefix(routePrefix ?? injectedRoutePrefix())}/`
  const base = typeof baseLocation === 'string'
    ? new URL(baseLocation, 'http://localhost')
    : baseLocation instanceof URL
      ? baseLocation
      : new URL(baseLocation.href)
  return new URL(pathname, base.origin).href
}

/**
 * Navigate the current page while retaining a browser-history return path.
 * @param url - Same-origin dashboard URL.
 * @param locationObject - Browser location or a test double.
 */
export function navigateToAgy(
  url: string,
  locationObject: Pick<Location, 'assign' | 'href'> = window.location,
): void {
  if (typeof locationObject.assign === 'function') locationObject.assign(url)
  else locationObject.href = url
}
