/**
 * Display-only official AGY usage policy.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/quota-policy
 */

import type { QuotaMode } from './types.ts'

/** One standalone official CLI `/usage` execution. */
export interface UsageTextRunner {
  runUsage(): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>
}

/** Value-free administrator view. No routing or authentication decision fields exist. */
export type QuotaView =
  | { readonly mode: 'disabled'; readonly available: false; readonly warning: string }
  | { readonly mode: 'cli-text'; readonly available: true; readonly text: string; readonly warning: string }
  | { readonly mode: 'cli-text'; readonly available: false; readonly error: string; readonly warning: string }

/**
 * Read display-only quota information. `cli-text` requires an administrator
 * surface and a standalone process; persistent AGY sessions never enter here.
 * @param mode - Configured quota policy.
 * @param options - Administrator authority and standalone CLI runner.
 * @returns unparsed human-readable view.
 */
export async function readQuotaView(
  mode: QuotaMode,
  options: { readonly administrator: boolean; readonly runner?: UsageTextRunner },
): Promise<QuotaView> {
  if (mode === 'disabled') {
    return {
      mode,
      available: false,
      warning: 'Machine-readable AGY quota is disabled; use the official /usage interface.',
    }
  }
  if (!options.administrator) throw new Error('AGY cli-text usage is restricted to administrator surfaces')
  const runner = options.runner
  if (runner === undefined) throw new Error('AGY cli-text usage requires a standalone official CLI runner')

  const result = await runner.runUsage()
  const warning = 'Official AGY usage text is display-only and must not drive routing or authentication state.'
  if (result.exitCode !== 0) {
    return {
      mode,
      available: false,
      error: boundedText(result.stderr || result.stdout || `official AGY /usage exited ${result.exitCode}`, 8_000),
      warning,
    }
  }
  return {
    mode,
    available: true,
    text: boundedText(result.stdout, 32_000),
    warning,
  }
}

function boundedText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(0, maxChars)
}
